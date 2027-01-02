import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { hasDatabaseInferredTenant } from '@open-mercato/shared/lib/events/organization-scope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { CommunicationChannel } from '../data/entities'
import { pushUnregister } from '../commands/push-unregister'
import { emitCommunicationChannelsEvent } from '../events'
import { withLockedChannel } from '../lib/channel-state-write'
import { bumpChannelLifecycleGeneration } from '../lib/lifecycle-generation'

const logger = createLogger('communication_channels').child({ component: 'user-deactivated-pause' })

const rawAuthUserUpdatedSchema = z.object({
  id: z.string().trim().min(1).optional(),
  userId: z.string().trim().min(1).optional(),
  tenantId: z.string().trim().min(1).optional(),
  organizationId: z.string().trim().min(1).nullable().optional(),
})

function parseAuthUserUpdatedPayload(
  payload: unknown,
): { id: string; tenantId: string; organizationId: string | null } | null {
  const parsed = rawAuthUserUpdatedSchema.safeParse(payload)
  if (!parsed.success) return null
  const id = parsed.data.id ?? parsed.data.userId
  const tenantId = parsed.data.tenantId
  if (!id || !tenantId) return null
  return {
    id,
    tenantId,
    organizationId: parsed.data.organizationId ?? null,
  }
}

/**
 * Subscriber: pause every personal communication channel owned by a user when
 * that user is deactivated (`auth.user.updated` with `isConfirmed === false`,
 * from either admin user updates or SCIM deactivation — issue #13938).
 *
 * Shared / tenant-wide channels (`user_id IS NULL`) are never touched.
 * Unlike `user-deleted-cascade`, stored credentials are preserved so a user
 * who is later reactivated can explicitly reconnect without losing account data.
 */
export const metadata = {
  event: 'auth.user.updated',
  persistent: true,
  id: 'communication_channels:user-deactivated-pause',
}

type SubscriberContext = {
  resolve: <T = unknown>(name: string) => T
  container?: unknown
  tenantId?: string | null
  organizationId?: string | null
}

function resolveContainer(ctx: SubscriberContext): AwilixContainer {
  if (ctx.container && typeof ctx.container === 'object' && 'resolve' in ctx.container) {
    return ctx.container as AwilixContainer
  }
  return { resolve: ctx.resolve.bind(ctx) } as unknown as AwilixContainer
}

export default async function handler(
  payload: unknown,
  ctx: SubscriberContext,
): Promise<void> {
  const parsed = parseAuthUserUpdatedPayload(payload)
  if (!parsed) return

  const em = (ctx.resolve('em') as EntityManager).fork()
  const user = await findOneWithDecryption(
    em,
    User,
    {
      id: parsed.id,
      tenantId: parsed.tenantId,
      deletedAt: null,
    },
    { fields: ['id', 'isConfirmed', 'organizationId'] },
    { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
  )
  // Active users (including normal profile updates) and already-deleted users
  // (handled by `user-deleted-cascade`) are no-ops here.
  if (!user || user.isConfirmed !== false) return

  const channels = await findWithDecryption(
    em,
    CommunicationChannel,
    {
      userId: parsed.id,
      tenantId: parsed.tenantId,
      deletedAt: null,
    },
    undefined,
    { tenantId: parsed.tenantId, organizationId: null },
  )

  const trustedTenantId =
    !hasDatabaseInferredTenant(ctx) &&
    typeof ctx.tenantId === 'string' &&
    ctx.tenantId.trim().length > 0 &&
    ctx.tenantId === parsed.tenantId
      ? ctx.tenantId
      : null

  const pausedChannels: Array<{
    id: string
    providerKey: string
    channelType: string
    organizationId: string | null
  }> = []
  let needsFlush = false

  for (const channel of channels) {
    if (channel.isActive === false) continue

    const channelState = (channel.channelState as { pushStatus?: unknown } | null) ?? null
    const pushOrgId = channel.organizationId ?? user.organizationId ?? parsed.organizationId ?? null
    let unregisteredPush = false
    if (channelState?.pushStatus === 'active' && pushOrgId) {
      try {
        const result = await pushUnregister({
          container: resolveContainer(ctx),
          scope: {
            tenantId: parsed.tenantId,
            organizationId: pushOrgId,
            userId: parsed.id,
          },
          input: { channelId: channel.id },
          eventScope: {
            tenantId: trustedTenantId,
            organizationId: trustedTenantId ? (channel.organizationId ?? null) : null,
          },
        })
        unregisteredPush = result.status === 'unregistered'
      } catch (err) {
        logger.warn('push unregister failed while pausing channel for deactivated user', {
          channelId: channel.id,
          err,
        })
        try {
          getTelemetryRuntime()?.reportError(err, {
            module: 'communication_channels',
            code: 'communication_channels.user_deactivated_push_unregister_failed',
            attributes: { channelId: channel.id },
          })
        } catch {
          logger.warn('could not report push unregister failure during user deactivation', {
            channelId: channel.id,
          })
        }
      }
    }

    if (unregisteredPush && typeof em.transactional === 'function') {
      // `pushUnregister` wrote `channelState` in its own transaction; apply
      // the pause under a fresh row lock so we never clobber `pushStatus: 'inactive'`.
      const committed = await withLockedChannel(
        em,
        { id: channel.id, tenantId: parsed.tenantId, organizationId: channel.organizationId ?? null },
        async (current, transaction) => {
          if (current.isActive === false) return false
          current.lastError = 'user-deactivated'
          bumpChannelLifecycleGeneration(current, { isActive: false })
          await transaction.flush()
          return true
        },
      )
      if (!committed) continue
    } else {
      channel.lastError = 'user-deactivated'
      bumpChannelLifecycleGeneration(channel, { isActive: false })
      needsFlush = true
    }

    pausedChannels.push({
      id: channel.id,
      providerKey: channel.providerKey,
      channelType: channel.channelType,
      organizationId: channel.organizationId ?? null,
    })
  }

  if (needsFlush) {
    await em.flush()
  }

  for (const channel of pausedChannels) {
    await emitCommunicationChannelsEvent(
      'communication_channels.channel.disconnected',
      {
        channelId: channel.id,
        userId: parsed.id,
        providerKey: channel.providerKey,
        channelType: channel.channelType,
        tenantId: parsed.tenantId,
        organizationId: channel.organizationId,
      },
      {
        persistent: true,
        tenantId: trustedTenantId,
        organizationId: trustedTenantId ? (channel.organizationId ?? null) : null,
      },
    )
  }
}
