import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import {
  COMMUNICATION_CHANNELS_DELIVER_OUTBOUND_COMMAND_ID,
  type DeliverOutboundMessageInput,
  type DeliverOutboundMessageResult,
} from '../commands/deliver-outbound-message'
import { Message } from '../../messages/data/entities'
import { MessageChannelLink } from '../data/entities'
import {
  AcceptedOutboundPersistenceError,
  acceptedOutboundDeliverySchema,
  reportAcceptedOutboundFailure,
  type AcceptedOutboundDelivery,
} from '../lib/accepted-outbound-delivery'
import { classifyOutboundError, computeBackoffMs, isCredentialsKeyUnavailableError } from '../lib/error-classification'
import { COMMUNICATION_CHANNELS_QUEUES, getCommunicationChannelsQueue } from '../lib/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('communication_channels').child({ component: 'outbound-delivery' })

/**
 * Worker payload — the subscriber enqueues `{ messageId, scope, attempt? }`.
 *
 * `attempt` starts at 1 on first enqueue. The worker increments it when
 * re-enqueueing for retry, until `MAX_ATTEMPTS` is reached.
 */
export type OutboundDeliveryPayload = {
  messageId: string
  scope: {
    tenantId: string
    organizationId: string | null
  }
  /** Attempt number, 1-based. Set by the subscriber for the first try; the worker increments on retry. */
  attempt?: number
  /** Force credential refresh on this attempt — used after a 401 from the provider. */
  forceCredentialRefresh?: boolean
  /** Participant of a "send separately" link; omitted for the joint link. */
  externalParticipantId?: string | null
  /** The exact outbound link written by the transaction sending a saved draft. @deprecated earliest-removal=0.13.0 Only jobs queued before the upgrade carry it. */
  draftLinkId?: string
}

type OutboundPersistencePayload = {
  scope: OutboundDeliveryPayload['scope']
  attempt?: number
  externalParticipantId?: string | null
  acceptedDelivery: AcceptedOutboundDelivery
}

type WorkerPayload = (OutboundDeliveryPayload | OutboundPersistencePayload) & {
  keyOutageRetryUntil?: number
}

export const OUTBOUND_DELIVERY_MAX_ATTEMPTS = 3
const KEY_OUTAGE_RETRY_DELAY_MS = 60_000
const KEY_OUTAGE_RETRY_WINDOW_MS = 60 * KEY_OUTAGE_RETRY_DELAY_MS

export const metadata: WorkerMeta = {
  queue: COMMUNICATION_CHANNELS_QUEUES.outbound,
  id: 'communication_channels:outbound-delivery',
  concurrency: 10,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
  container?: CommandRuntimeContext['container']
}

async function hasCommittedDraftDelivery(
  em: EntityManager,
  { messageId, scope }: OutboundDeliveryPayload,
  draftLinkId: string,
): Promise<boolean> {
  let committed = false
  await withAtomicFlush(em, [async () => {
    const message = await findOneWithDecryption(
      em, Message, { id: messageId, ...scope, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope,
    )
    if (!message || message.isDraft) return
    const link = await findOneWithDecryption(
      em, MessageChannelLink, { id: draftLinkId, messageId, ...scope, direction: 'outbound' }, undefined, scope,
    )
    committed = Boolean(link)
  }], { transaction: true })
  return committed
}

/**
 * Outbound delivery worker.
 *
 * Dispatches the `deliver_outbound_message` command which performs the actual
 * send. The command returns a classified result:
 *   - `delivered` / `already_delivered` / `no_channel_link` / `not_due` → return.
 *   - `failed` with `requiresReauth` and no forced refresh yet → one immediate
 *      retry with a forced credential refresh.
 *   - `failed` with `participantDelivery` → the participants own the schedule:
 *      re-enqueue at their `nextAttemptAt` (the command used this worker's short
 *      backoff for the first attempts, then the configured retry delay, until
 *      the delivery window closes), or stop when none is pending.
 *   - legacy links without participants: `transient: true` → exponential backoff
 *      up to `OUTBOUND_DELIVERY_MAX_ATTEMPTS`; `transient: false` → stop.
 *
 * The command already wrote the failure record + emitted `.delivery_failed`,
 * so the worker just decides whether to schedule another attempt.
 *
 * We DO NOT throw on a recorded delivery-failure outcome — that would let the
 * queue apply its own retry policy on top of ours, double-retrying. Explicit
 * re-enqueue with delayMs is the portable, controllable pattern. The one
 * exception is an unexpected exception before provider acceptance: we
 * re-enqueue up to our max and then rethrow for queue observability. Once the
 * provider accepts a send, retries may only run with its persistence receipt.
 */
export default async function handle(
  job: QueuedJob<WorkerPayload>,
  ctx: HandlerContext,
): Promise<void> {
  const payload = job.payload
  const { scope, attempt = 1, externalParticipantId } = payload
  const retryingPersistence = 'acceptedDelivery' in payload
  const acceptedDelivery = retryingPersistence
    ? acceptedOutboundDeliverySchema.safeParse(payload.acceptedDelivery).data
    : undefined
  if (retryingPersistence && !acceptedDelivery) {
    reportAcceptedOutboundFailure('persistence', { jobId: job.id, attempt })
    return
  }
  const messageId = retryingPersistence ? payload.acceptedDelivery.messageId : payload.messageId
  const forceCredentialRefresh = retryingPersistence ? undefined : payload.forceCredentialRefresh

  const commandBus = ctx.resolve<CommandBus>('commandBus')
  let outcome: DeliverOutboundMessageResult
  try {
    const container = ctx.container
    if (!container || typeof container.hasRegistration !== 'function' || container.hasRegistration('commandBus') !== true) {
      throw new Error('[internal] Outbound delivery requires the producer registration-capable container')
    }
    const commandCtx: CommandRuntimeContext = {
      container,
      auth: null,
      tenantId: scope.tenantId,
      organizationScope: null,
      selectedOrganizationId: scope.organizationId ?? null,
      organizationIds: scope.organizationId ? [scope.organizationId] : null,
      ...(retryingPersistence ? { systemActor: true } : {}),
    }
    if (!retryingPersistence && payload.draftLinkId) {
      const em = ctx.resolve<EntityManager>('em').fork()
      if (!await hasCommittedDraftDelivery(em, payload, payload.draftLinkId)) return
    }
    const { result } = await commandBus.execute<
      DeliverOutboundMessageInput,
      DeliverOutboundMessageResult
    >(
      COMMUNICATION_CHANNELS_DELIVER_OUTBOUND_COMMAND_ID,
      {
        input: {
          messageId,
          scope,
          forceCredentialRefresh,
          externalParticipantId,
          ...(attempt < OUTBOUND_DELIVERY_MAX_ATTEMPTS ? { transientRetryDelayMs: computeBackoffMs(attempt) } : {}),
          ...(retryingPersistence ? { acceptedDelivery } : {}),
        },
        ctx: commandCtx,
      },
    )
    outcome = result
  } catch (err) {
    const encryptionUnavailable = isEncryptionUnavailableError(err)
    if (encryptionUnavailable || isCredentialsKeyUnavailableError(err)) {
      const now = Date.now()
      const keyOutageRetryUntil = payload.keyOutageRetryUntil ?? now + KEY_OUTAGE_RETRY_WINDOW_MS
      const retryAfterSeconds = encryptionUnavailable ? Number(new Headers(err.headers).get('Retry-After')) : 0
      const delayMs = Number.isFinite(retryAfterSeconds)
        ? Math.max(KEY_OUTAGE_RETRY_DELAY_MS, Math.ceil(retryAfterSeconds * 1_000))
        : KEY_OUTAGE_RETRY_DELAY_MS
      if (now + delayMs > keyOutageRetryUntil) throw err
      await enqueueDelivery({ ...payload, keyOutageRetryUntil }, delayMs)
      return
    }

    if (err instanceof AcceptedOutboundPersistenceError || retryingPersistence) {
      const persistenceError = err instanceof AcceptedOutboundPersistenceError ? err : undefined
      const receipt = persistenceError ? persistenceError.receipt : acceptedDelivery
      const transient = persistenceError?.transient ?? classifyOutboundError(err).transient
      const attributes = { messageId, attempt, channelLinkId: receipt?.channelLinkId }
      reportAcceptedOutboundFailure('persistence', attributes)
      if (receipt && transient && attempt < OUTBOUND_DELIVERY_MAX_ATTEMPTS) {
        try {
          await reenqueue({ scope, externalParticipantId, acceptedDelivery: receipt }, attempt)
        } catch {
          // A retry of the original provider-send job has no acceptance receipt.
          reportAcceptedOutboundFailure('retry_enqueue', attributes)
        }
      }
      return
    }
    // Unexpected error inside the command itself (e.g. DB blip). Re-enqueue
    // up to MAX_ATTEMPTS so we don't lose deliveries due to infrastructure flakes.
    const errorMessage = err instanceof Error ? err.message : String(err)
    logger.warn('command threw during delivery attempt', { attempt, messageId, reason: errorMessage })
    if (attempt < OUTBOUND_DELIVERY_MAX_ATTEMPTS) {
      await reenqueue(job.payload, attempt)
      return
    }
    // Attempts exhausted on an unexpected command exception — rethrow so the
    // failure reaches the queue's dead-letter / observability (see header note).
    throw err
  }

  if (retryingPersistence) return

  switch (outcome.status) {
    case 'delivered':
    case 'already_delivered':
    case 'no_channel_link':
    case 'not_due':
      return
    case 'failed': {
      // Reauth (401 / invalid_grant): the command already flipped the channel to
      // `requires_reauth`. Give the credentials exactly one forced-refresh retry
      // before giving up — a near-expiry access token whose proactive refresh
      // was skipped can still recover here. If we already forced a refresh and
      // still got a reauth error, the token is unrecoverable: stop (the operator
      // must reconnect).
      // The forced flag rides on every later attempt, so this branch runs once.
      if (outcome.requiresReauth && !forceCredentialRefresh) {
        logger.warn('reauth failure; retrying once with a forced credential refresh', { attempt, messageId, providerKey: outcome.providerKey, reason: outcome.error })
        await reenqueue({ ...job.payload, forceCredentialRefresh: true }, attempt)
        return
      }
      if (outcome.participantDelivery) {
        const nextAttemptAt = outcome.participantDelivery.nextAttemptAt
        if (nextAttemptAt) {
          logger.warn('delivery failure; participants retry later', { attempt, messageId, providerKey: outcome.providerKey, nextAttemptAt, reason: outcome.error })
          // A second of slack so the job never lands before the participant claim is due.
          await reenqueue(job.payload, attempt, Math.max(0, Date.parse(nextAttemptAt) - Date.now()) + 1000)
          return
        }
        logger.error('giving up on message delivery', { messageId, attempt, providerKey: outcome.providerKey, reason: outcome.error })
        return
      }
      if (outcome.transient && attempt < OUTBOUND_DELIVERY_MAX_ATTEMPTS) {
        logger.warn('transient delivery failure; re-enqueueing', { attempt, messageId, providerKey: outcome.providerKey, reason: outcome.error })
        const retryAt = outcome.retryAt ? Date.parse(outcome.retryAt) : NaN
        const delayMs = Number.isFinite(retryAt) ? Math.max(computeBackoffMs(attempt), retryAt - Date.now()) : undefined
        await reenqueue(job.payload, attempt, delayMs)
        return
      }
      // Permanent or attempts exhausted — `.delivery_failed` was already emitted
      // by the command, so we stop here.
      logger.error('giving up on message delivery', { messageId, attempt, providerKey: outcome.providerKey, reason: outcome.error })
      return
    }
  }
}

async function reenqueue(payload: WorkerPayload, attempt: number, delayMs: number = computeBackoffMs(attempt)): Promise<void> {
  await enqueueDelivery({ ...payload, attempt: attempt + 1 }, delayMs)
}

async function enqueueDelivery(payload: WorkerPayload, delayMs: number): Promise<void> {
  const queueName = 'draftLinkId' in payload && payload.draftLinkId
    ? COMMUNICATION_CHANNELS_QUEUES.draftOutbound
    : COMMUNICATION_CHANNELS_QUEUES.outbound
  await getCommunicationChannelsQueue(queueName).enqueue(payload as unknown as Record<string, unknown>, { delayMs })
}
