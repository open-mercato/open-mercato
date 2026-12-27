import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { CommunicationChannel } from '../data/entities'
import { getChannelAdapterRegistry } from '../lib/adapter-registry-singleton'
import { COMMUNICATION_CHANNELS_QUEUES } from '../lib/queue'
import { pushRenew } from '../commands/push-renew'
import { emitCommunicationChannelsEvent } from '../events'
import { findActiveChannelOwnerIds } from '../lib/owner-active'

const logger = createLogger('communication_channels').child({ component: 'push-renew-watch' })

export type PushRenewWatchPayload = {
  scope?: { tenantId: string; organizationId: string | null }
  channelId?: string
}

export const metadata: WorkerMeta = {
  queue: COMMUNICATION_CHANNELS_QUEUES.pushRenewWatch,
  id: 'communication_channels:push-renew-watch',
  concurrency: 1,
}

type HandlerContext = JobContext & { resolve: <T = unknown>(name: string) => T }

const DEFAULT_LEAD_HOURS = Math.max(
  1,
  Number.parseInt(process.env.OM_PUSH_RENEWAL_LEAD_HOURS ?? '24', 10) || 24,
)

export default async function handle(
  job: QueuedJob<PushRenewWatchPayload>,
  ctx: HandlerContext,
): Promise<void> {
  const em = (ctx.resolve('em') as EntityManager).fork()
  const cutoffMs = Date.now() + DEFAULT_LEAD_HOURS * 60 * 60 * 1000
  const scope = job?.payload?.scope ?? null

  const where: Record<string, unknown> = {
    providerKey: { $ne: 'gmail' },
    isActive: true,
    status: 'connected',
    deletedAt: null,
  }
  if (!scope?.tenantId) return
  where.tenantId = scope.tenantId
  where.$or = [
    { organizationId: scope.organizationId },
    { organizationId: null, channelType: 'calendar' },
  ]
  if (typeof job?.payload?.channelId === 'string') where.id = job.payload.channelId

  const channels = await findWithDecryption(
    em,
    CommunicationChannel,
    where,
    undefined,
    { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
  )

  const activeOwnerIds = await findActiveChannelOwnerIds(
    em,
    channels.map((channel) => channel.userId),
    { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
  )

  const registry = getChannelAdapterRegistry()
  const containerProxy = (ctx as unknown as { container?: unknown }).container
  let renewed = 0
  let failed = 0

  for (const channel of channels) {
    if (channel.userId && !activeOwnerIds.has(channel.userId)) continue
    const adapter = registry.get(channel.providerKey)
    if (!adapter || typeof adapter.registerPush !== 'function' || typeof adapter.unregisterPush !== 'function') {
      continue
    }

    const organizationId = channel.organizationId ?? scope?.organizationId ?? null
    if (!organizationId) continue

    if (
      typeof adapter.resolvePushNotificationUrl === 'function' &&
      adapter.resolvePushNotificationUrl({ scope: { tenantId: channel.tenantId, organizationId } }) === null
    ) {
      continue
    }

    const state =
      (channel.channelState as {
        watchExpirationMs?: number | null
        pushExpiresAt?: string
        pushStatus?: string
        pushReconcilePending?: boolean
      } | null) ?? null
    const pushStatus = state?.pushStatus ?? null
    const reconcile = state?.pushReconcilePending === true || job?.payload?.channelId === channel.id
    const shouldRetryFailed = pushStatus === 'failed'
    const expirationMs = state?.watchExpirationMs ?? Date.parse(state?.pushExpiresAt ?? '')
    const isExpiring = pushStatus === 'active' && expirationMs <= cutoffMs

    if (!reconcile && !shouldRetryFailed && !isExpiring) continue

    try {
      if (!channel.organizationId) {
        if (!channel.userId) continue
        const owner = await findOneWithDecryption(
          em,
          User,
          { tenantId: scope.tenantId, organizationId, id: channel.userId, deletedAt: null, isConfirmed: true },
          { fields: ['id'] },
          { tenantId: scope.tenantId, organizationId },
        )
        if (!owner) continue
      }
      const container = resolveContainer(containerProxy, ctx)
      const result = await pushRenew({
        container,
        scope: {
          tenantId: channel.tenantId,
          organizationId,
          userId: channel.userId ?? null,
        },
        input: { channelId: channel.id },
      })
      if (result.pushStatus === 'active') {
        renewed += 1
        await emitCommunicationChannelsEvent(
          'communication_channels.push.renewed',
          {
            channelId: channel.id,
            providerKey: channel.providerKey,
            tenantId: channel.tenantId,
            organizationId,
          },
          { persistent: false },
        )
      } else {
        failed += 1
      }
    } catch (err) {
      failed += 1
      getTelemetryRuntime()?.reportError(err, {
        module: 'communication_channels',
        code: 'communication_channels.push_renew_failed',
        attributes: { channelId: channel.id },
      })
      logger.warn('failed to renew provider push subscription', {
        channelId: channel.id,
        providerKey: channel.providerKey,
        err,
      })
    }
  }

  if (renewed > 0 || failed > 0) {
    logger.info('provider push watch renewal summary', { renewed, failed })
  }
}

function resolveContainer(
  containerProxy: unknown,
  ctx: { resolve: <T = unknown>(name: string) => T },
): import('awilix').AwilixContainer {
  if (containerProxy && typeof containerProxy === 'object' && 'resolve' in containerProxy) {
    return containerProxy as import('awilix').AwilixContainer
  }
  return { resolve: ctx.resolve.bind(ctx) } as unknown as import('awilix').AwilixContainer
}
