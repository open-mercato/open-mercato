import type { SubscriberContext } from '@open-mercato/events'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { CalendarEventLink, CalendarInteractionStatus } from '../data/entities'
import { handleInteractionRestored } from '../lib/demotion'
import { upsertInteractionStatus } from '../lib/interaction-status'
import { runHubReadCommittedTx } from '../lib/lifecycle'
import { acquireInteractionLock } from '../lib/meeting-locks'
import { enqueueOutbound } from '../lib/queues'
import { createRuntimeDemotionDeps } from '../lib/runtime-deps'

const logger = createLogger('calendar_sync').child({ component: 'subscriber:interaction-outbound' })

export const metadata = {
  event: 'customers.interaction.*',
  persistent: true,
  id: 'calendar_sync:interaction-outbound',
}

type InteractionEventPayload = {
  id?: string
  interactionId?: string
  tenantId?: string
  organizationId?: string
  syncOrigin?: string | null
}

const HANDLED_EVENTS = new Set([
  'customers.interaction.created',
  'customers.interaction.updated',
  'customers.interaction.completed',
  'customers.interaction.canceled',
  'customers.interaction.reverted',
])

export default async function handle(
  payload: InteractionEventPayload,
  ctx: SubscriberContext,
): Promise<void> {
  if (!ctx.eventName || !HANDLED_EVENTS.has(ctx.eventName)) {
    return
  }
  if (payload.syncOrigin === 'calendar_sync') {
    return
  }

  const interactionId = payload.interactionId ?? payload.id
  const tenantId = ctx.tenantId ?? payload.tenantId
  const organizationId = ctx.organizationId ?? payload.organizationId
  if (!interactionId || !tenantId || !organizationId) return

  const em = (ctx.resolve('em') as EntityManager).fork()
  const demotionDeps = createRuntimeDemotionDeps(ctx, em)

  // Undo of delete or demotion emits customers.interaction.created -> run single restore handler first
  if (ctx.eventName === 'customers.interaction.created') {
    await handleInteractionRestored(demotionDeps, {
      tenantId,
      organizationId,
      interactionId,
    })
  }

  // State-based status-row steps & outbound enqueue check
  const row = await demotionDeps.interactions.findById({
    interactionId,
    tenantId,
    organizationId,
    includeDeleted: true,
  })
  if (!row || row.deletedAt) return

  const now = new Date()
  let enqueueTarget: { linkId: string; connectionId: string } | null = null

  await runHubReadCommittedTx(em.fork(), async (trx) => {
    await acquireInteractionLock(trx, interactionId)

    const links = await trx.find(
      CalendarEventLink,
      {
        tenantId,
        organizationId,
        interactionId,
        deletedAt: null,
        state: { $nin: ['unlinked', 'deleting', 'demoting'] },
      },
      { populate: ['connection'] },
    )
    const statusRow = await trx.findOne(CalendarInteractionStatus, {
      tenantId,
      organizationId,
      interactionId,
    })

    if (links.length === 0 && !statusRow) {
      return
    }

    const primary = links.find((l) => l.isPrimary) ?? null
    const owningPrimary =
      primary && primary.pushEnabled && (primary.origin === 'crm' || primary.isOrganizer)
        ? primary
        : null

    const isCanceledNow = row.status === 'canceled'
    const currentBasis = statusRow?.statusBasis ?? 'live'
    const observedChanged = (statusRow?.observedCanceled ?? false) !== isCanceledNow

    if (observedChanged || owningPrimary || (!owningPrimary && !isCanceledNow && currentBasis === 'cancelled')) {
      const nextBasis =
        !owningPrimary && !isCanceledNow && currentBasis === 'cancelled'
          ? 'live'
          : currentBasis
      const basisDisagrees = (isCanceledNow && nextBasis !== 'cancelled') || (!isCanceledNow && nextBasis === 'cancelled')

      await upsertInteractionStatus(trx, {
        tenantId,
        organizationId,
        interactionId,
        statusBasis: nextBasis,
        observedCanceled: isCanceledNow,
        ...(observedChanged && isCanceledNow ? { basisUserOwned: true } : {}),
        ...(owningPrimary && basisDisagrees ? { statusPushPendingAt: now } : {}),
        ...(!owningPrimary && !isCanceledNow && currentBasis === 'cancelled'
          ? { basisUserOwned: true, statusPushPendingAt: null }
          : {}),
      })
    }

    if (owningPrimary) {
      enqueueTarget = {
        linkId: owningPrimary.id,
        connectionId: owningPrimary.connection.id,
      }
    }
  })

  if (enqueueTarget) {
    const target = enqueueTarget as { linkId: string; connectionId: string }
    await enqueueOutbound({
      linkId: target.linkId,
      connectionId: target.connectionId,
      tenantId,
      organizationId,
      interactionId,
      reason: ctx.eventName,
    })
  }

  logger.debug('Processed interaction outbound subscriber', { interactionId, queued: Boolean(enqueueTarget) })
}
