import { z } from 'zod'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CommunicationChannel } from '../data/entities'
import { getChannelAdapterRegistry } from '../lib/adapter-registry-singleton'
import { refreshCredentialsIfNeeded } from '../lib/credential-refresh'
import { emitCommunicationChannelsEvent } from '../events'
import { sameSyncState, syncState, withLockedChannel } from '../lib/channel-state-write'
import { channelOrgScopeWhere } from '../lib/access-control'
import { isPushStateKey } from '../lib/push-state'
import { readStoredInboundSources } from '../lib/inbound-sources'
import { COMMUNICATION_CHANNELS_QUEUES, getCommunicationChannelsQueue } from '../lib/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { PushRegistration } from '../lib/adapter'
import { resolveChannelCredentials } from '../lib/channel-credentials'

const logger = createLogger('communication_channels').child({ component: 'push-register' })

const PUSH_REGISTER_MAX_SOURCE_ATTEMPTS = 3
const WATCH_RECONCILE_DELAY_MS = 60_000

type PushRegisterFailureCode =
  | 'communication_channels.watch_reconcile_mark_failed'
  | 'communication_channels.watch_stop_after_turn_off_failed'

/**
 * The attempt budget ran out while saves kept landing: the channel is marked
 * `pushReconcilePending` and the renewal worker re-registers it against the
 * newest saved labels shortly after, keeping the sync cursor.
 */
function reportPushRegisterError(error: unknown, channelId: string, code: PushRegisterFailureCode): void {
  try {
    getTelemetryRuntime()?.reportError(error, { module: 'communication_channels', code, attributes: { channelId } })
  } catch {
    logger.warn('could not report a push registration failure', { channelId })
  }
}

async function markReconcilePending(
  em: EntityManager,
  channel: Pick<CommunicationChannel, 'id' | 'tenantId' | 'organizationId'>,
): Promise<void> {
  try {
    await withLockedChannel(em, channel, async (current, transaction) => {
      current.channelState = { ...(current.channelState ?? {}), pushReconcilePending: true }
      await transaction.flush()
    })
  } catch (error) {
    logger.warn('could not mark the watch for reconciliation', { channelId: channel.id, err: error })
    reportPushRegisterError(error, channel.id, 'communication_channels.watch_reconcile_mark_failed')
  }
}

export async function scheduleWatchReconciliation(
  channel: Pick<CommunicationChannel, 'id'>,
  scope: { tenantId: string; organizationId: string },
): Promise<void> {
  try {
    await getCommunicationChannelsQueue(COMMUNICATION_CHANNELS_QUEUES.gmailRenewWatch).enqueue(
      { scope: { tenantId: scope.tenantId, organizationId: scope.organizationId }, channelId: channel.id },
      { delayMs: WATCH_RECONCILE_DELAY_MS },
    )
  } catch (error) {
    logger.warn('could not schedule watch reconciliation; the next renewal run picks it up', { channelId: channel.id, err: error })
    try {
      getTelemetryRuntime()?.reportError(error, {
        module: 'communication_channels',
        code: 'communication_channels.watch_reconcile_schedule_failed',
        attributes: { channelId: channel.id },
      })
    } catch {
      logger.warn('could not report a watch reconciliation scheduling failure', { channelId: channel.id })
    }
  }
}

/**
 * Spec C § Phase C5 — Register provider push delivery for a channel.
 *
 * Resolves credentials + tenant OAuth client config, then calls
 * `adapter.registerPush(...)`. Applies the returned state patch to
 * `channel.channelState` and flips `pollIntervalSeconds` to the
 * adapter's recommendation (or leaves it as-is on failure so polling
 * fallback continues).
 *
 * Idempotent: calling on a channel that already has `pushStatus='active'`
 * is OK — the adapter re-issues the underlying registration and we update
 * the cursor / expiry to the new value.
 */

export const pushRegisterSchema = z.object({
  channelId: z.string().uuid(),
})

export interface PushRegisterScope {
  tenantId: string
  organizationId: string
  userId?: string | null
}

export interface PushRegisterResult {
  channelId: string
  pushStatus: 'active' | 'failed'
  channelState: Record<string, unknown>
  skipped?: boolean
  error?: { code: string; message: string }
}

type CredentialsServiceLike = {
  resolve: (
    integrationId: string,
    scope: { organizationId: string; tenantId: string; userId?: string | null },
  ) => Promise<Record<string, unknown> | null>
  save?: (
    integrationId: string,
    credentials: Record<string, unknown>,
    scope: { organizationId: string; tenantId: string; userId?: string | null },
  ) => Promise<void>
}

export interface PushRegisterOptions {
  /**
   * Apply only the push-delivery keys of the registration patch and leave the
   * sync cursor (Gmail `historyId`) untouched, even when it did not move while
   * the provider call ran. Used by the inbound-sources change, whose watch
   * re-register must not step over history the channel has not synced yet.
   */
  preserveSyncCursor?: boolean
}

export async function pushRegister(params: {
  container: AwilixContainer
  scope: PushRegisterScope
  input: { channelId: string }
  options?: PushRegisterOptions
}): Promise<PushRegisterResult> {
  const input = pushRegisterSchema.parse(params.input)
  const { container, scope } = params

  const em = (container.resolve('em') as EntityManager).fork()
  const dscope = { tenantId: scope.tenantId, organizationId: null as string | null }

  const channel = await findOneWithDecryption(
    em,
    CommunicationChannel,
    {
      id: input.channelId,
      tenantId: scope.tenantId,
      ...channelOrgScopeWhere(scope.organizationId),
      deletedAt: null,
    },
    undefined,
    dscope,
  )
  if (!channel) {
    throw createCrudFormError(
      'Channel not found',
      { channelId: 'Channel not found' },
      { status: 404 },
    )
  }
  if (!channel.isActive || channel.status !== 'connected') {
    throw createCrudFormError(
      'Channel must be connected to register push',
      { channelId: `Channel status is ${channel.status}` },
      { status: 400 },
    )
  }

  const adapter = getChannelAdapterRegistry().get(channel.providerKey)
  if (!adapter) {
    throw createCrudFormError(
      'Channel provider is not available',
      { channelId: `No adapter for provider "${channel.providerKey}"` },
      { status: 400 },
    )
  }
  if (typeof adapter.registerPush !== 'function') {
    throw createCrudFormError(
      'Push delivery is not supported on this provider',
      { channelId: `Provider "${channel.providerKey}" does not implement registerPush` },
      { status: 409 },
    )
  }

  // Credentials.
  let credentialsService: CredentialsServiceLike | null = null
  try {
    credentialsService = container.resolve('integrationCredentialsService') as CredentialsServiceLike
  } catch {
    credentialsService = null
  }
  // Resolve credentials at the channel's OWN org, not the caller's scope org.
  // Tenant-wide channels store `organization_id = NULL` and their credentials
  // live at `organization_id = tenantId` (see connect-credential-channel.ts).
  // Keying on `channel.organizationId ?? tenantId` matches the write key for
  // both org-scoped (per-user) and tenant-wide channels; keying on the caller's
  // scope org would silently resolve `{}` for a tenant-wide channel.
  const credentialsScope = {
    tenantId: scope.tenantId,
    organizationId: channel.organizationId ?? scope.tenantId,
    userId: channel.userId ?? null,
  }
  let credentials: Record<string, unknown> = {}
  if (channel.credentialsRef && credentialsService) {
    try {
      credentials =
        (await resolveChannelCredentials(credentialsService, channel, credentialsScope)) ?? {}
    } catch {
      credentials = {}
    }
  }
  const refreshed = await refreshCredentialsIfNeeded(
    { adapter, channelId: channel.id, credentialsRef: channel.credentialsRef, credentials, scope: credentialsScope },
    { credentialsService },
  )
  credentials = refreshed.credentials

  // Per-provider provider config and notification URL gate.
  let providerConfig: Record<string, unknown> | undefined
  let notificationUrl = ''

  if (typeof adapter.resolvePushNotificationUrl === 'function') {
    const resolvedUrl = adapter.resolvePushNotificationUrl({
      scope: { tenantId: scope.tenantId, organizationId: scope.organizationId },
    })
    if (resolvedUrl === null) {
      return {
        channelId: channel.id,
        pushStatus: 'failed',
        skipped: true,
        channelState: (channel.channelState as Record<string, unknown> | null) ?? {},
        error: { code: 'push_not_configured', message: 'Push notifications are not configured for this provider' },
      }
    }
    notificationUrl = resolvedUrl
  } else if (channel.providerKey === 'gmail') {
    const topic = process.env.OM_GMAIL_PUBSUB_TOPIC
    providerConfig = { pubsubTopic: topic ?? '' }
    notificationUrl = '' // Gmail does not use a per-call URL; Pub/Sub subscription is preconfigured.
  }

  const extraPushStateKeys = adapter.pushStateKeys
  const channelLockTarget = {
    id: channel.id,
    tenantId: channel.tenantId,
    organizationId: channel.organizationId ?? null,
  }
  const previousPushState = structuredClone(
    (channel.channelState as Record<string, unknown> | null) ?? {},
  )

  // Gmail keeps one watch per mailbox, so the label set registered last wins.
  // A save of the inbound sources (or a renewal) that read an older setting
  // can finish after a newer save; when the setting moved during the provider
  // call, register again with the newest one instead of persisting the stale
  // watch (bounded; the last attempt is persisted as is).
  let sources = readStoredInboundSources(channel.inboundSources)
  let sourcesVersion = channel.inboundSourcesUpdatedAt?.getTime() ?? null
  let startingCursor = structuredClone(syncState(channel.channelState, extraPushStateKeys))
  let registration: PushRegistration | null = null
  let persistedState: Record<string, unknown> | null | undefined
  let abandoned = false
  for (let attempt = 1; attempt <= PUSH_REGISTER_MAX_SOURCE_ATTEMPTS; attempt += 1) {
    let attemptRegistration: PushRegistration
    try {
      attemptRegistration = await adapter.registerPush({
        channelId: channel.id,
        credentials,
        scope: { tenantId: scope.tenantId, organizationId: scope.organizationId },
        notificationUrl,
        providerConfig,
        channelState: previousPushState,
        ...(sources ? { inboundSources: sources } : {}),
      })
    } catch (err) {
      // A retry runs because a newer save landed during the previous call, so
      // Gmail may now hold the older labels: leave the channel marked for
      // reconciliation instead of relying on the next renewal days later.
      if (attempt > 1) {
        await markReconcilePending(em, channelLockTarget)
        await scheduleWatchReconciliation(channel, scope)
      }
      const message = err instanceof Error ? err.message : 'registerPush threw'
      throw createCrudFormError(
        'Push registration failed',
        { channelId: message.slice(0, 500) },
        { status: 502 },
      )
    }
    registration = attemptRegistration
    const isLastAttempt = attempt === PUSH_REGISTER_MAX_SOURCE_ATTEMPTS
    const outcome = await withLockedChannel(em, channelLockTarget, async (current, transaction) => {
      const pushStillWanted = (current.channelState as Record<string, unknown> | null)?.pushStatus === 'active'
      if (params.options?.preserveSyncCursor === true && !pushStillWanted) {
        return { abandoned: true as const, state: current.channelState ?? {} }
      }
      const currentVersion = current.inboundSourcesUpdatedAt?.getTime() ?? null
      if (currentVersion !== sourcesVersion && !isLastAttempt) {
        return {
          retry: {
            sources: readStoredInboundSources(current.inboundSources),
            version: currentVersion,
            cursor: structuredClone(syncState(current.channelState, extraPushStateKeys)),
          },
        }
      }
      const patch = { ...attemptRegistration.channelStatePatch }
      const hasGmailCursor = channel.providerKey === 'gmail' && (
        current.channelState?.historyId != null ||
        current.channelState?.pendingMessagesHistoryIdSnapshot != null ||
        current.channelState?.pendingMessagesPageToken != null
      )
      if (hasGmailCursor) delete patch.historyId
      if (
        params.options?.preserveSyncCursor === true ||
        !sameSyncState(startingCursor, current.channelState, extraPushStateKeys)
      ) {
        for (const key of Object.keys(patch)) {
          if (!isPushStateKey(key, extraPushStateKeys)) delete patch[key]
        }
      }
      const reconcilePending = currentVersion !== sourcesVersion
      const nextState: Record<string, unknown> = { ...(current.channelState ?? {}), ...patch }
      if (reconcilePending) nextState.pushReconcilePending = true
      else delete nextState.pushReconcilePending
      current.channelState = nextState
      if (attemptRegistration.status === 'active' && typeof attemptRegistration.recommendedPollIntervalSeconds === 'number') {
        current.pollIntervalSeconds = attemptRegistration.recommendedPollIntervalSeconds
      }
      await transaction.flush()
      return { state: current.channelState, reconcilePending }
    })
    if (!outcome) {
      persistedState = undefined
      break
    }
    if (outcome.abandoned) {
      abandoned = true
      persistedState = outcome.state
      break
    }
    if (outcome.retry) {
      sources = outcome.retry.sources
      sourcesVersion = outcome.retry.version
      startingCursor = outcome.retry.cursor
      continue
    }
    persistedState = outcome.state
    if (outcome.reconcilePending) await scheduleWatchReconciliation(channel, scope)
    break
  }

  if (!persistedState || !registration) {
    const { translate } = await resolveTranslations()
    throw createCrudFormError(translate('communication_channels.detail.notFound'), undefined, { status: 404 })
  }

  // Push was turned off while an automatic re-register (after a save, or a
  // reconciliation) was in flight: do not bring the watch back.
  if (abandoned) {
    if (typeof adapter.unregisterPush === 'function') {
      try {
        await adapter.unregisterPush({
          channelId: channel.id,
          credentials,
          scope: { tenantId: scope.tenantId, organizationId: scope.organizationId },
          channelState: persistedState,
        })
      } catch (error) {
        logger.warn('could not stop the watch created after push was turned off', { channelId: channel.id, err: error })
        reportPushRegisterError(error, channel.id, 'communication_channels.watch_stop_after_turn_off_failed')
      }
    }
    return {
      channelId: channel.id,
      pushStatus: 'failed',
      channelState: persistedState,
      error: { code: 'push_inactive', message: '[internal] Push delivery was turned off while the watch was being re-registered' },
    }
  }

  if (registration.status === 'active') {
    // Stop a superseded non-Gmail watch ONLY after the new watch state has committed,
    // so a renewal never leaves the stored state pointing at a stopped subscription.
    if (
      channel.providerKey !== 'gmail' &&
      previousPushState.pushStatus === 'active' &&
      typeof adapter.unregisterPush === 'function'
    ) {
      const prevWatchId = previousPushState.watchChannelId ?? previousPushState.watchId ?? null
      const nextWatchId = persistedState.watchChannelId ?? persistedState.watchId ?? null
      if (prevWatchId && prevWatchId !== nextWatchId) {
        try {
          await adapter.unregisterPush({
            channelId: channel.id,
            credentials,
            scope: { tenantId: scope.tenantId, organizationId: scope.organizationId },
            channelState: previousPushState,
          })
        } catch (stopErr) {
          logger.warn('best-effort stop of superseded push subscription failed', {
            channelId: channel.id,
            err: stopErr,
          })
        }
      }
    }

    await emitCommunicationChannelsEvent(
      'communication_channels.push.registered',
      {
        channelId: channel.id,
        providerKey: channel.providerKey,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      },
      {
        persistent: true,
        tenantId: channel.tenantId ?? scope.tenantId,
        organizationId: channel.organizationId ?? null,
      },
    )
  } else {
    await emitCommunicationChannelsEvent(
      'communication_channels.push.failed',
      {
        channelId: channel.id,
        providerKey: channel.providerKey,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        error: registration.error ?? null,
      },
      {
        persistent: true,
        tenantId: channel.tenantId ?? scope.tenantId,
        organizationId: channel.organizationId ?? null,
      },
    )
  }

  return {
    channelId: channel.id,
    pushStatus: registration.status,
    channelState: persistedState ?? {},
    error: registration.error,
  }
}
