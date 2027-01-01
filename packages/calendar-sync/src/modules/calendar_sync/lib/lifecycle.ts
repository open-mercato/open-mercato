import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { acquireInteractionLocksOrdered, acquireMeetingLocksOrdered } from './meeting-locks'
import { randomUUID } from 'node:crypto'
import { IsolationLevel, LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { calculateBackoffDelayMs } from '@open-mercato/shared/lib/delivery/retry'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  CalendarChannelSetup,
  CalendarConnection,
  CalendarEventLink,
  CalendarExternalEvent,
  CalendarSeriesIdentity,
  type CalendarConnectionPausedReason,
  type CalendarConnectionStatus,
  type CalendarLinkState,
} from '../data/entities'
import { emitCalendarSyncEvent } from '../events'
import { readCalendarSyncConfig, type CalendarSyncConfig } from './config'
import {
  buildCalendarProviderAuthContext,
  ensureCalendarPushRegistered,
  findActiveCalendarOwnerIds,
  isCalendarOwnerActive,
  markBackingChannelRequiresReauth,
  readChannelRow,
  resolveUserHomeOrganizationId,
  type ChannelRowSnapshot,
  type CredentialsServiceLike,
} from './channel-reader'
import {
  getCalendarProviderAdapter,
  isCalendarAuthError,
  isCalendarRateLimitError,
  type CalendarProviderAdapter,
} from './provider'
import {
  enqueueInboundSync,
  enqueueLifecycleReconcile,
  enqueueOutbound,
} from './queues'

const logger = createLogger('calendar_sync').child({ component: 'lifecycle' })

const CLEANUP_BATCH_SIZE = 100
const DISCOVERY_BACKOFF_BASE_MS = 5 * 60_000

export type DesiredConnectionTransition = {
  status: CalendarConnectionStatus
  pausedReason: CalendarConnectionPausedReason | null
  lastError: string | null
}

/**
 * Pure level-triggered mapping from current `CommunicationChannel` row to
 * desired `CalendarConnection` state (spec § Inbound flow step 2).
 */
export function deriveDesiredConnectionState(
  channel: ChannelRowSnapshot | null,
  current: {
    status: CalendarConnectionStatus
    pausedReason?: CalendarConnectionPausedReason | null
    lastError?: string | null
    organizationId?: string | null
  },
  options?: { ownerActive?: boolean },
): DesiredConnectionTransition {
  const isOrgLess = !current.organizationId
  const preserveOrgRequiredError = (fallback: string | null) =>
    isOrgLess ? 'organization_required' : fallback

  if (!channel || channel.deletedAt) {
    return {
      status: 'paused',
      pausedReason: 'channel_deleted',
      lastError: preserveOrgRequiredError(null),
    }
  }
  if (options?.ownerActive === false) {
    return {
      status: 'paused',
      pausedReason: 'disconnect',
      lastError: preserveOrgRequiredError(null),
    }
  }
  if (channel.status === 'requires_reauth') {
    return {
      status: 'requires_reauth',
      pausedReason: null,
      lastError: preserveOrgRequiredError('requires_reauth'),
    }
  }
  if (channel.status === 'error') {
    return {
      status: 'error',
      pausedReason: null,
      lastError: preserveOrgRequiredError('channel_error'),
    }
  }
  if (channel.status === 'disconnected' || !channel.isActive) {
    return {
      status: 'paused',
      pausedReason: 'disconnect',
      lastError: preserveOrgRequiredError(null),
    }
  }
  if (channel.status === 'connected') {
    if (isOrgLess) {
      return {
        status: 'error',
        pausedReason: null,
        lastError: 'organization_required',
      }
    }
    // Sticky sync errors stay in error until explicit or automatic retry
    if (
      current.status === 'error' &&
      current.lastError !== 'channel_error' &&
      current.lastError !== 'organization_required'
    ) {
      return {
        status: 'error',
        pausedReason: null,
        lastError: current.lastError ?? null,
      }
    }
    return {
      status: 'active',
      pausedReason: null,
      lastError: null,
    }
  }
  return {
    status: 'paused',
    pausedReason: 'disconnect',
    lastError: preserveOrgRequiredError(null),
  }
}

/**
 * Shared eligibility predicate for calendar discovery attempts (`isSetupAttemptEligible`),
 * used by both the safety-net scan and the attempt-start transaction.
 */
export function isSetupAttemptEligible(
  setup: {
    attempts: number
    lastAttemptAt?: Date | null
    retryAfterAt?: Date | null
  },
  now: Date = new Date(),
  config: Pick<CalendarSyncConfig, 'discoveryMaxAttempts'> = readCalendarSyncConfig(),
): boolean {
  if (setup.attempts >= config.discoveryMaxAttempts) return false
  if (setup.retryAfterAt && setup.retryAfterAt.getTime() > now.getTime()) return false
  if (!setup.lastAttemptAt) return true
  const backoffMs = calculateBackoffDelayMs(Math.max(1, setup.attempts), {
    baseDelayMs: DISCOVERY_BACKOFF_BASE_MS,
    maxJitterMs: 0,
  })
  return setup.lastAttemptAt.getTime() <= now.getTime() - backoffMs
}

export type DerivedSetupState = 'setting_up' | 'setup_failed' | 'setup_blocked_reauth'

/**
 * Derives UI state for `GET /api/calendar_sync/setups` per spec precedence:
 * 1. Channel status = 'requires_reauth' -> 'setup_blocked_reauth'
 * 2. setup.lastError = 'requires_reauth' and channel not 'connected' -> 'setup_blocked_reauth'
 * 3. Reconnected generation mismatch -> 'setting_up' (before cap check)
 * 4. setup.attempts >= discoveryMaxAttempts -> 'setup_failed'
 * 5. Otherwise -> 'setting_up'
 */
export function deriveSetupState(
  channel: Pick<ChannelRowSnapshot, 'status' | 'lifecycleGeneration'> | null,
  setup: {
    attempts: number
    lastError?: string | null
    channelGenerationSeen?: string | null
  },
  config: Pick<CalendarSyncConfig, 'discoveryMaxAttempts'> = readCalendarSyncConfig(),
): DerivedSetupState {
  if (channel?.status === 'requires_reauth') {
    return 'setup_blocked_reauth'
  }
  if (setup.lastError === 'requires_reauth' && channel?.status !== 'connected') {
    return 'setup_blocked_reauth'
  }
  if (
    channel &&
    setup.channelGenerationSeen !== null &&
    setup.channelGenerationSeen !== undefined &&
    String(setup.channelGenerationSeen) !== String(channel.lifecycleGeneration)
  ) {
    return 'setting_up'
  }
  if (setup.attempts >= config.discoveryMaxAttempts) {
    return 'setup_failed'
  }
  return 'setting_up'
}

export async function runHubReadCommittedTx<T>(
  em: EntityManager,
  fn: (trx: EntityManager) => Promise<T>,
): Promise<T> {
  return em.transactional(fn, { isolationLevel: IsolationLevel.READ_COMMITTED })
}

export type LifecycleReconcileDeps = {
  em: EntityManager
  credentialsService: CredentialsServiceLike
  getAdapter?: (providerKey: string) => CalendarProviderAdapter | undefined
  resolveHomeOrg?: (em: EntityManager, userId: string, tenantId: string) => Promise<string | null>
  enqueueInbound?: typeof enqueueInboundSync
  enqueueReconcile?: typeof enqueueLifecycleReconcile
  enqueueOutboundJob?: typeof enqueueOutbound
  ensurePush?: typeof ensureCalendarPushRegistered
  emitEvent?: typeof emitCalendarSyncEvent
  now?: () => Date
  config?: CalendarSyncConfig
}

function nextEpoch(current: string | null | undefined): string {
  return (BigInt(current ?? '0') + 1n).toString()
}

/**
 * Picks the next primary candidate among remaining linked links for an interaction
 * sharing its own meeting key, or null if none remain.
 */
function pickNextPrimaryCandidate(links: CalendarEventLink[], excludeLinkId: string): CalendarEventLink | null {
  const eligible = links.filter(
    (link) =>
      link.id !== excludeLinkId &&
      !link.deletedAt &&
      link.state === 'linked' &&
      link.placement === 'interaction' &&
      !link.isPrivate,
  )
  if (eligible.length === 0) return null
  eligible.sort((a, b) => {
    if (a.isOrganizer !== b.isOrganizer) return a.isOrganizer ? -1 : 1
    if ((a.origin === 'crm') !== (b.origin === 'crm')) return a.origin === 'crm' ? -1 : 1
    return a.createdAt.getTime() - b.createdAt.getTime()
  })
  return eligible[0] ?? null
}

/**
 * Resumable, epoch-fenced disconnect/delete cleanup for a paused connection.
 */
export async function runFencedConnectionCleanup(
  deps: LifecycleReconcileDeps,
  input: { connectionId: string; tenantId: string },
): Promise<{ completed: boolean; capped: boolean }> {
  const config = deps.config ?? readCalendarSyncConfig()
  const nowFn = deps.now ?? (() => new Date())
  const emit = deps.emitEvent ?? emitCalendarSyncEvent

  // Step 1: check connection state, cap, and increment cleanup_attempts in its own short tx
  const precheck = await runHubReadCommittedTx(deps.em, async (trx) => {
    const conn = await trx.findOne(
      CalendarConnection,
      { id: input.connectionId, tenantId: input.tenantId, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
    )
    if (!conn || conn.status !== 'paused') {
      return { proceed: false as const, capped: false }
    }
    if (conn.cleanupEpoch === conn.leaseEpoch) {
      return { proceed: false as const, capped: false, alreadyDone: true }
    }
    const channel = await readChannelRow(trx, conn.channelId, conn.tenantId, LockMode.PESSIMISTIC_READ)
    const ownerActive = conn.userId ? await isCalendarOwnerActive(trx, conn.userId, conn.tenantId) : true
    const channelStillPaused =
      !channel || channel.deletedAt !== null || !channel.isActive || channel.status === 'disconnected' || !ownerActive
    if (!channelStillPaused) {
      return { proceed: false as const, capped: false }
    }
    if (conn.cleanupAttempts >= config.cleanupMaxAttempts) {
      if (conn.organizationId) {
        conn.lastError = 'cleanup_failed'
      }
      await trx.flush()
      return {
        proceed: false as const,
        capped: true,
        providerKey: conn.providerKey,
        organizationId: conn.organizationId ?? null,
      }
    }
    conn.cleanupAttempts += 1
    await trx.flush()
    return {
      proceed: true as const,
      revocationEpoch: conn.leaseEpoch,
      pausedReason: conn.pausedReason ?? 'disconnect',
      providerKey: conn.providerKey,
      organizationId: conn.organizationId ?? null,
    }
  })

  if ('alreadyDone' in precheck && precheck.alreadyDone) {
    return { completed: true, capped: false }
  }
  if (!precheck.proceed) {
    if (precheck.capped) {
      await emit('calendar_sync.connection.failed', {
        connectionId: input.connectionId,
        providerKey: precheck.providerKey,
        reason: 'cleanup_failed',
        tenantId: input.tenantId,
        organizationId: precheck.organizationId,
      }, { persistent: true, ...organizationEventScope({ tenantId: input.tenantId, organizationId: precheck.organizationId }) })
    }
    return { completed: false, capped: precheck.capped }
  }

  const cleanupBatch = async (trx: EntityManager): Promise<boolean | 'more'> => {
    const conn = await trx.findOne(
      CalendarConnection,
      { id: input.connectionId, tenantId: input.tenantId, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
    )
    if (!conn || conn.status !== 'paused' || conn.leaseEpoch !== precheck.revocationEpoch) {
      return false
    }
    const channel = await readChannelRow(trx, conn.channelId, conn.tenantId, LockMode.PESSIMISTIC_READ)
    const ownerActive = conn.userId ? await isCalendarOwnerActive(trx, conn.userId, conn.tenantId) : true
    const channelStillPaused =
      !channel || channel.deletedAt !== null || !channel.isActive || channel.status === 'disconnected' || !ownerActive
    if (!channelStillPaused) {
      return false
    }

    if (conn.cleanupEpoch === conn.leaseEpoch) return true
    const now = nowFn()
    const scope = {
      connection: conn.id,
      tenantId: conn.tenantId,
      ...(conn.organizationId ? { organizationId: conn.organizationId } : {}),
      state: { $nin: ['deleting', 'unlinked'] as CalendarLinkState[] },
      deletedAt: null,
    }
    const batch = await trx.find(CalendarEventLink, scope, {
      fields: ['id', 'icalUid', 'interactionId'], orderBy: { id: 'asc' }, limit: CLEANUP_BATCH_SIZE,
    })
    const meetings = new Map(batch.map(link => [link.id, link.icalUid]))
    if (conn.organizationId) {
      await acquireMeetingLocksOrdered(trx, conn.organizationId, batch.flatMap(link => link.icalUid ? [link.icalUid] : []))
    }
    const interactions = new Map(batch.map(link => [link.id, link.interactionId]))
    await acquireInteractionLocksOrdered(trx, batch.flatMap(link => link.interactionId ? [link.interactionId] : []))
    const links = batch.length ? await trx.find(CalendarEventLink, {
      ...scope, id: { $in: [...meetings.keys()] },
    }, { refresh: true }) : []
    for (const link of links) {
      if (link.icalUid !== meetings.get(link.id) || link.interactionId !== interactions.get(link.id)) continue
      const wasPrimary = link.isPrimary
      const interactionId = link.interactionId

      link.isPrimary = false
      link.state = 'unlinked'
      link.unlinkReason = precheck.pausedReason === 'channel_deleted' ? 'channel_deleted' : 'disconnect'
      link.stateChangedAt = now
      link.statusHeldAt = null

      if (wasPrimary && interactionId && link.icalUid) {
        // Two-phase flush so partial unique index on (interaction_id) WHERE is_primary is never violated
        await trx.flush()
        const siblings = await trx.find(CalendarEventLink, {
          tenantId: conn.tenantId,
          organizationId: link.organizationId,
          interactionId,
          icalUid: link.icalUid,
          instanceKey: link.instanceKey,
          deletedAt: null,
        })
        const nextPrimary = pickNextPrimaryCandidate(siblings, link.id)
        if (nextPrimary) {
          nextPrimary.isPrimary = true
          nextPrimary.syncedInteractionUpdatedAt = link.syncedInteractionUpdatedAt
          nextPrimary.pendingWriteHash = link.pendingWriteHash
          nextPrimary.pendingWriteWasPristine = link.pendingWriteWasPristine
        }
        link.syncedInteractionUpdatedAt = null
        link.pendingWriteHash = null
        link.pendingWriteWasPristine = null
      }
    }

    if (batch.length > 0) {
      await trx.flush()
      return 'more'
    }

    await trx.nativeUpdate(CalendarExternalEvent, {
      connectionId: conn.id, tenantId: conn.tenantId, deletedAt: null,
    }, { deletedAt: now })

    await trx.nativeDelete(CalendarSeriesIdentity, {
      connectionId: conn.id,
      tenantId: conn.tenantId,
    })

    conn.cleanupEpoch = conn.leaseEpoch
    if (conn.lastError === 'cleanup_failed' && conn.organizationId) {
      conn.lastError = null
    }
    await trx.flush()
    return true
  }

  let completed: boolean | 'more'
  do {
    completed = await runHubReadCommittedTx(deps.em.fork(), cleanupBatch)
  } while (completed === 'more')
  return { completed, capped: false }
}

/**
 * Main level-triggered lifecycle reconciler for a calendar channel.
 */
export async function reconcileCalendarChannelLifecycle(
  deps: LifecycleReconcileDeps,
  input: { channelId: string; tenantId: string },
): Promise<{ action: 'discovered' | 'reconciled' | 'skipped' | 'requeued' }> {
  const config = deps.config ?? readCalendarSyncConfig()
  const nowFn = deps.now ?? (() => new Date())
  const getAdapter = deps.getAdapter ?? getCalendarProviderAdapter
  const resolveHomeOrg = deps.resolveHomeOrg ?? resolveUserHomeOrganizationId
  const triggerInbound = deps.enqueueInbound ?? enqueueInboundSync
  const triggerReconcile = deps.enqueueReconcile ?? enqueueLifecycleReconcile
  const triggerOutbound = deps.enqueueOutboundJob ?? enqueueOutbound
  const registerPush = deps.ensurePush ?? ensureCalendarPushRegistered

  // Check if a connection already exists for this channel; if not, run discovery flow first.
  const existingCount = await deps.em.count(CalendarConnection, {
    channelId: input.channelId,
    tenantId: input.tenantId,
    deletedAt: null,
  })

  let discoveredConnectionId: string | null = null
  let discoveredOrgId: string | null = null
  let discoveredChannel: ChannelRowSnapshot | null = null

  if (existingCount === 0) {
    // Serialize discovery attempts on the channel even when no setup row exists yet.
    const attemptStart = await runHubReadCommittedTx(deps.em, async (trx) => {
      const channel = await readChannelRow(trx, input.channelId, input.tenantId, LockMode.PESSIMISTIC_WRITE)
      if (!channel || channel.deletedAt || !channel.isActive || channel.status !== 'connected') {
        return { shouldDiscover: false as const }
      }
      if (channel.userId && !(await isCalendarOwnerActive(trx, channel.userId, channel.tenantId))) {
        return { shouldDiscover: false as const }
      }
      const adapter = getAdapter(channel.providerKey)
      if (!adapter) {
        return { shouldDiscover: false as const }
      }

      // Guarded insert: create setup row only if no live connection exists
      const connCheckBefore = await trx.findOne(CalendarConnection, {
        channelId: channel.id,
        tenantId: channel.tenantId,
        deletedAt: null,
      })
      if (connCheckBefore) {
        return { shouldDiscover: false as const }
      }

      let setup = await trx.findOne(
        CalendarChannelSetup,
        { channelId: channel.id, tenantId: channel.tenantId },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      )
      if (!setup) {
        setup = trx.create(CalendarChannelSetup, {
          channelId: channel.id,
          tenantId: channel.tenantId,
          organizationId: channel.organizationId,
          userId: channel.userId ?? '00000000-0000-0000-0000-000000000000',
          attempts: 0,
        })
        trx.persist(setup)
        await trx.flush()
      }

      // Fresh check after lock under READ COMMITTED
      const connCheckAfter = await trx.findOne(CalendarConnection, {
        channelId: channel.id,
        tenantId: channel.tenantId,
        deletedAt: null,
      })
      if (connCheckAfter) {
        trx.remove(setup)
        await trx.flush()
        return { shouldDiscover: false as const }
      }

      const now = nowFn()
      // Step 1: generation reset
      if (
        setup.channelGenerationSeen !== null &&
        setup.channelGenerationSeen !== undefined &&
        String(setup.channelGenerationSeen) !== String(channel.lifecycleGeneration)
      ) {
        setup.attempts = 0
        setup.lastAttemptAt = null
        setup.attemptToken = null
        setup.lastError = null
        setup.channelGenerationSeen = channel.lifecycleGeneration
      }

      // Step 2: eligibility check
      if (!isSetupAttemptEligible(setup, now, config)) {
        await trx.flush()
        return { shouldDiscover: false as const }
      }

      // Step 3: count attempt before provider call
      const attemptToken = randomUUID()
      setup.attempts += 1
      setup.attemptToken = attemptToken
      setup.lastAttemptAt = now
      setup.channelGenerationSeen = channel.lifecycleGeneration
      await trx.flush()

      return {
        shouldDiscover: true as const,
        channel,
        adapter,
        attemptToken,
        attemptGeneration: channel.lifecycleGeneration,
      }
    })

    if (attemptStart.shouldDiscover) {
      const { channel, adapter, attemptToken, attemptGeneration } = attemptStart
      let discoveryResult:
        | { kind: 'ok'; externalCalendarId: string; timezone: string | null }
        | { kind: 'auth_error'; reason: string }
        | { kind: 'rate_limit'; retryAfter?: number }
        | { kind: 'other_error'; reason: string }

      // (2) Provider call outside transaction
      try {
        const { authCtx, cleanup } = await buildCalendarProviderAuthContext({
          em: deps.em,
          credentialsService: deps.credentialsService,
          channel,
          timeoutMs: config.adapterCallTimeoutMs,
        })
        try {
          const primary = await adapter.resolvePrimaryCalendar(authCtx)
          discoveryResult = {
            kind: 'ok',
            externalCalendarId: primary.externalCalendarId,
            timezone: primary.timezone,
          }
        } finally {
          cleanup()
        }
      } catch (err) {
        if (isCalendarAuthError(err)) {
          discoveryResult = { kind: 'auth_error', reason: err.code }
        } else if (isCalendarRateLimitError(err)) {
          discoveryResult = { kind: 'rate_limit', retryAfter: err.retryAfter }
        } else {
          const code = (err as { code?: unknown } | null)?.code
          discoveryResult = {
            kind: 'other_error',
            reason: typeof code === 'string' && code.length > 0 ? code : 'discovery_failed',
          }
        }
      }

      // (3) Closing transaction (discovery commit fence or token-fenced failure write)
      if (discoveryResult.kind === 'ok') {
        const resolvedOrgId = channel.organizationId
          ?? (channel.userId ? await resolveHomeOrg(deps.em, channel.userId, channel.tenantId) : null)

        const committed = await runHubReadCommittedTx(deps.em, async (trx) => {
          const currentChannel = await readChannelRow(trx, channel.id, channel.tenantId, LockMode.PESSIMISTIC_READ)
          const setup = await trx.findOne(
            CalendarChannelSetup,
            { channelId: channel.id, tenantId: channel.tenantId },
            { lockMode: LockMode.PESSIMISTIC_WRITE },
          )
          if (
            !currentChannel ||
            currentChannel.deletedAt ||
            !currentChannel.isActive ||
            currentChannel.status !== 'connected' ||
            (currentChannel.userId && !(await isCalendarOwnerActive(trx, currentChannel.userId, currentChannel.tenantId))) ||
            String(currentChannel.lifecycleGeneration) !== String(attemptGeneration) ||
            !setup ||
            setup.attemptToken !== attemptToken
          ) {
            return { committed: false as const, requeue: true }
          }
          const existingConn = await trx.findOne(CalendarConnection, {
            channelId: channel.id,
            tenantId: channel.tenantId,
            deletedAt: null,
          })
          if (existingConn) {
            return { committed: false as const, requeue: true }
          }

          const now = nowFn()
          const hasOrg = Boolean(resolvedOrgId)
          const connection = trx.create(CalendarConnection, {
            tenantId: channel.tenantId,
            organizationId: resolvedOrgId,
            providerKey: channel.providerKey,
            channelId: channel.id,
            userId: channel.userId ?? setup.userId,
            externalCalendarId: discoveryResult.externalCalendarId,
            status: hasOrg ? 'active' : 'error',
            lastError: hasOrg ? null : 'organization_required',
            channelGeneration: attemptGeneration,
            statusChangedAt: now,
            settingsUpdatedAt: now,
            fullResyncRequestedAt: hasOrg ? now : null,
          })
          trx.persist(connection)
          trx.remove(setup)
          await trx.flush()
          return {
            committed: true as const,
            connectionId: connection.id,
            organizationId: resolvedOrgId,
            channel: currentChannel,
          }
        })

        if (!committed.committed) {
          await triggerReconcile({ channelId: channel.id, tenantId: channel.tenantId })
          return { action: 'requeued' }
        }
        discoveredConnectionId = committed.connectionId
        discoveredOrgId = committed.organizationId
        discoveredChannel = committed.channel
      } else if (discoveryResult.kind === 'auth_error') {
        const marked = await runHubReadCommittedTx(deps.em, async (trx) => {
          const currentChannel = await readChannelRow(trx, channel.id, channel.tenantId, LockMode.PESSIMISTIC_WRITE)
          const setup = await trx.findOne(
            CalendarChannelSetup,
            { channelId: channel.id, tenantId: channel.tenantId },
            { lockMode: LockMode.PESSIMISTIC_WRITE },
          )
          if (
            !currentChannel ||
            currentChannel.deletedAt ||
            !currentChannel.isActive ||
            currentChannel.status !== 'connected' ||
            (currentChannel.userId && !(await isCalendarOwnerActive(trx, currentChannel.userId, currentChannel.tenantId))) ||
            String(currentChannel.lifecycleGeneration) !== String(attemptGeneration) ||
            !setup ||
            setup.attemptToken !== attemptToken
          ) {
            return { requeue: true }
          }
          const transition = await markBackingChannelRequiresReauth(trx, {
            channelId: channel.id,
            tenantId: channel.tenantId,
            organizationId: currentChannel.organizationId,
            reason: discoveryResult.reason,
          })
          setup.lastError = 'requires_reauth'
          await trx.flush()
          return { requeue: false, transition }
        })
        await marked.transition?.emitAfterCommit()
        if (marked.requeue) {
          await triggerReconcile({ channelId: channel.id, tenantId: channel.tenantId })
          return { action: 'requeued' }
        }
      } else if (discoveryResult.kind === 'rate_limit') {
        await runHubReadCommittedTx(deps.em, async (trx) => {
          const setup = await trx.findOne(
            CalendarChannelSetup,
            { channelId: channel.id, tenantId: channel.tenantId },
            { lockMode: LockMode.PESSIMISTIC_WRITE },
          )
          if (!setup) return
          if (setup.attemptToken === attemptToken) {
            setup.attempts = Math.max(0, setup.attempts - 1)
            setup.lastError = 'rate_limited'
          }
          if (typeof discoveryResult.retryAfter === 'number') {
            const candidate = new Date(nowFn().getTime() + discoveryResult.retryAfter * 1000)
            if (!setup.retryAfterAt || candidate.getTime() > setup.retryAfterAt.getTime()) {
              setup.retryAfterAt = candidate
            }
          }
          await trx.flush()
        })
      } else {
        await runHubReadCommittedTx(deps.em, async (trx) => {
          const setup = await trx.findOne(
            CalendarChannelSetup,
            { channelId: channel.id, tenantId: channel.tenantId },
            { lockMode: LockMode.PESSIMISTIC_WRITE },
          )
          if (!setup || setup.attemptToken !== attemptToken) return
          setup.lastError = discoveryResult.reason
          await trx.flush()
        })
      }
    }
  }

  // (4) Always run the reconcile transaction (steps 1-5)
  const postActions = await runHubReadCommittedTx(deps.em, async (trx) => {
    const connections = await trx.find(
      CalendarConnection,
      { channelId: input.channelId, tenantId: input.tenantId, deletedAt: null },
      { orderBy: { id: 'ASC' }, lockMode: LockMode.PESSIMISTIC_WRITE },
    )
    const channel = await readChannelRow(trx, input.channelId, input.tenantId, LockMode.PESSIMISTIC_READ)
    const setup = await trx.findOne(
      CalendarChannelSetup,
      { channelId: input.channelId, tenantId: input.tenantId },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
    )

    // Backstop: remove stale setup row if connection exists or channel is gone/disconnected
    const setupOwnerActive =
      setup && setup.userId ? await isCalendarOwnerActive(trx, setup.userId, setup.tenantId) : true
    if (
      setup &&
      (connections.length > 0 || !channel || channel.deletedAt || !channel.isActive || channel.status === 'disconnected' || !setupOwnerActive)
    ) {
      trx.remove(setup)
    }

    const activeOwnerIds = await findActiveCalendarOwnerIds(
      trx,
      connections.map((conn) => conn.userId),
      input.tenantId,
    )

    const toSyncInbound: Array<{ connectionId: string; tenantId: string; organizationId: string }> = []
    const toCleanup: Array<{ connectionId: string; tenantId: string }> = []
    const toRegisterPush: Array<{ channel: ChannelRowSnapshot; organizationId: string }> = []
    const toRetryDeleting: Array<{ linkId: string; connectionId: string; tenantId: string; organizationId: string; interactionId: string | null }> = []
    const now = nowFn()

    for (const conn of connections) {
      // Pinning rule for org-less connections
      if (!conn.organizationId) {
        const pinnedOrg = channel?.organizationId ?? (await resolveHomeOrg(trx, conn.userId, conn.tenantId))
        if (pinnedOrg) {
          conn.organizationId = pinnedOrg
          conn.status = 'paused'
          conn.lastError = null
        }
      }

      const ownerActive = conn.userId ? activeOwnerIds.has(conn.userId) : true
      const desired = deriveDesiredConnectionState(
        channel,
        {
          status: conn.status,
          pausedReason: conn.pausedReason ?? null,
          lastError: conn.lastError ?? null,
          organizationId: conn.organizationId ?? null,
        },
        { ownerActive },
      )

      const statusChanged =
        desired.status !== conn.status ||
        (desired.pausedReason ?? null) !== (conn.pausedReason ?? null) ||
        (desired.lastError ?? null) !== (conn.lastError ?? null)

      const generationChanged =
        channel !== null && String(channel.lifecycleGeneration) !== String(conn.channelGeneration)

      const leavingActive = conn.status === 'active' && desired.status !== 'active'
      const enteringPaused = desired.status === 'paused' && conn.status !== 'paused'
      const enteringActive = desired.status === 'active' && conn.status !== 'active'

      if (statusChanged || generationChanged) {
        conn.status = desired.status
        conn.pausedReason = desired.pausedReason
        conn.lastError = desired.lastError
        if (statusChanged) {
          conn.statusChangedAt = now
        }
        if (channel) {
          conn.channelGeneration = channel.lifecycleGeneration
        }
        if (leavingActive || enteringPaused || generationChanged) {
          conn.leaseEpoch = nextEpoch(conn.leaseEpoch)
          conn.syncLeaseOwner = null
          conn.syncLeaseUntil = null
          conn.cleanupAttempts = 0
        }
        if (enteringPaused) {
          conn.providerPageState = null
          conn.traversalMode = null
          conn.traversalRunId = null
          conn.traversalStartedAt = null
          conn.traversalHorizonFrom = null
          conn.traversalHorizonTo = null
          conn.fullResyncRequestedAt = now
        }
        if (enteringActive) {
          conn.consecutiveFailures = 0
          conn.fullResyncRequestedAt = now
        }
      }

      if (conn.status === 'active' && conn.organizationId) {
        if (enteringActive || generationChanged) {
          toSyncInbound.push({
            connectionId: conn.id,
            tenantId: conn.tenantId,
            organizationId: conn.organizationId,
          })
        }
        if (enteringActive && channel) {
          toRegisterPush.push({ channel, organizationId: conn.organizationId })
          // Re-enqueue outbound for any deleting links waiting on reactivation
          const deletingLinks = await trx.find(CalendarEventLink, {
            connection: conn.id,
            tenantId: conn.tenantId,
            state: 'deleting',
            deletedAt: null,
          })
          for (const dl of deletingLinks) {
            toRetryDeleting.push({
              linkId: dl.id,
              connectionId: conn.id,
              tenantId: conn.tenantId,
              organizationId: conn.organizationId,
              interactionId: dl.interactionId ?? null,
            })
          }
        }
      } else if (conn.status === 'paused' && conn.cleanupEpoch !== conn.leaseEpoch) {
        toCleanup.push({ connectionId: conn.id, tenantId: conn.tenantId })
      }
    }

    await trx.flush()
    return { toSyncInbound, toCleanup, toRegisterPush, toRetryDeleting }
  })

  // Post-commit side effects
  if (discoveredConnectionId && discoveredOrgId && discoveredChannel) {
    await registerPush({
      em: deps.em,
      credentialsService: deps.credentialsService,
      channel: discoveredChannel,
      organizationId: discoveredOrgId,
    })
    await triggerInbound({ connectionId: discoveredConnectionId, tenantId: input.tenantId })
  }

  for (const pushTarget of postActions.toRegisterPush) {
    await registerPush({
      em: deps.em,
      credentialsService: deps.credentialsService,
      channel: pushTarget.channel,
      organizationId: pushTarget.organizationId,
    })
  }
  for (const inboundTarget of postActions.toSyncInbound) {
    await triggerInbound({ connectionId: inboundTarget.connectionId, tenantId: inboundTarget.tenantId })
  }
  for (const delTarget of postActions.toRetryDeleting) {
    await triggerOutbound({
      linkId: delTarget.linkId,
      connectionId: delTarget.connectionId,
      tenantId: delTarget.tenantId,
      organizationId: delTarget.organizationId,
      interactionId: delTarget.interactionId,
      reason: 'reactivation_deleting',
    })
  }
  for (const cleanupTarget of postActions.toCleanup) {
    try {
      await runFencedConnectionCleanup(deps, cleanupTarget)
    } catch {
      const attributes = { connectionId: cleanupTarget.connectionId }
      const message = 'Fenced connection cleanup failed (will resume on next tick)'
      logger.error(message, attributes)
      reportTelemetryError(new Error(`[internal] ${message}`), {
        module: 'calendar_sync',
        code: 'calendar_sync.fenced_cleanup_failed',
        attributes,
      })
    }
  }

  return { action: discoveredConnectionId ? 'discovered' : 'reconciled' }
}
